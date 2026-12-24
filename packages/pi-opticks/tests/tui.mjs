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
async function investigate() {
  const file = process.env.OPTICKS_TEST_RDC;
  assert.ok(
    live && file && process.env.OPTICKS_RDC_EXE && !/["\x00-\x1f]/.test(file),
  );
  if (process.env.OPTICKS_TEST_RESEARCH === "1")
    assert.ok(
      process.env.OPTICKS_TEST_PROJECT &&
        !/["\x00-\x1f]/.test(process.env.OPTICKS_TEST_PROJECT),
    );
  const initial = await terminal(async (view, enter) => {
    await enter(
      '/gpu "' +
        file +
        (process.env.OPTICKS_TEST_RESEARCH === "1"
          ? '" --source "' +
            process.env.OPTICKS_TEST_PROJECT +
            '" 研究这帧的渲染方案，调查关键资源的生产与消费，提取中间纹理，分析性能，区分证据与推测。'
          : '" 这帧最耗时的操作是什么？检查最昂贵绘制的输入绑定和输出纹理，判断是否存在着色器瓶颈，给出证据。'),
    );
    await poll(() => view().includes("已交给后台"));
    return observe();
  });
  const [task] = initial.items;
  assert.ok(task.investigating);
  console.log("Investigation", task.id);
  const read = async (op) => {
    const response = await request(cwd, { op, id: task.id }, { start: false });
    assert.equal(response.pid, initial.pid);
    return response.item;
  };
  const item = await poll(async () => {
    const row = await read("report");
    assert.notEqual(row.status, "failed", row.error);
    return row.status === "done" && row;
  }, 420000);
  const trace = await read("trace");
  console.log(
    item.result,
    item.evidence,
    trace.events.filter((e) => e.event === "probe"),
  );
  if (process.env.OPTICKS_TEST_RESEARCH === "1") {
    assert.equal(item.analysis.workflow, "research");
    assert.ok(trace.profile.skills.includes("rendering-research"));
    assert.match(item.evidence.join("\n"), /源码 · unverified/);
  }
  assert.equal(item.model, "gpt-6.3-astra");
  assert.ok(trace.events.some((e) => e.event === "probe" && e.exports > 0));
  await terminal(async (view, enter) => {
    await enter("/report " + task.id.slice(0, 8));
    await poll(
      () => view().includes("texture.png") && view().includes("完整报告"),
    );
  });
  return initial;
}
async function gpu() {
  const file = process.env.OPTICKS_TEST_RDC;
  assert.ok(file && process.env.OPTICKS_RDC_EXE);
  const initial = await terminal(async (view, enter) => {
    await enter('/gpu "' + file + '"');
    await poll(() => view().includes("已交给后台"));
    return observe();
  });
  const [task] = initial.items;
  assert.ok(task.gpu);
  const item = await poll(async () => {
    const { pid, item } = await request(
      cwd,
      { op: "report", id: task.id },
      { start: false },
    );
    assert.equal(pid, initial.pid);
    assert.notEqual(item.status, "failed", item.error);
    return item.status === "done" && item;
  }, 180000);
  console.log(item.result);
  assert.match(item.result, /GPU Duration/);
  assert.match(item.result, /PSO/);
  await terminal(async (view, enter) => {
    await enter("/report " + task.id.slice(0, 8));
    await poll(() => view().includes(item.sha256.slice(0, 16)));
    await enter("/trace " + task.id.slice(0, 8));
    await poll(() => view().includes("replay"));
  });
  if (process.env.OPTICKS_TEST_EVENT) {
    const short = task.id.slice(0, 8);
    const detail = await terminal(async (view, enter) => {
      await enter("/gpu-event " + short + " " + process.env.OPTICKS_TEST_EVENT);
      await poll(() => view().includes("已交给后台"));
      const row = (await observe()).items[0];
      assert.notEqual(row.id, task.id);
      return row;
    });
    const full = await poll(async () => {
      const { item } = await request(
        cwd,
        { op: "report", id: detail.id },
        { start: false },
      );
      assert.notEqual(item.status, "failed", item.error);
      return item.status === "done" && item;
    }, 180000);
    assert.equal(full.sha256, item.sha256);
    assert.match(full.result, /Bindings/);
    assert.match(full.result, /Invocations/);
    console.log("Verified real event replay", detail.id);
    await terminal(async (view, enter) => {
      await enter("/gpu-diff " + short + " " + detail.id.slice(0, 8));
      await poll(
        () => view().includes("Events ") && view().includes("Passes "),
      );
    });
  }
  return initial;
}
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
  return initial;
}
async function cleanup(initial) {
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
  if (process.argv.includes("--investigate")) {
    await investigate();
    console.log("Local evidence retained at", cwd);
  } else await cleanup(await (process.argv.includes("--gpu") ? gpu() : run()));
  console.log("PASS");
  process.exit(0);
} catch (e) {
  console.error(e.message, "Evidence retained at", cwd);
  process.exit(1);
}
