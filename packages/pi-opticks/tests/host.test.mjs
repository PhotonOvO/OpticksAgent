import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { project, request } from "../ipc.mjs";

test(
  "Host owns scheduling, survives reconnects, deduplicates and isolates projects",
  { timeout: 30000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "pi-opticks-test-"));
    process.env.OPTICKS_STATE_HOME = home;
    process.env.PI_CODING_AGENT_DIR = join(home, "empty");
    const other = join(home, "other");
    await mkdir(other);
    await mkdir(join(other, ".git"));
    await mkdir(join(other, "src"));
    assert.equal(project(other).dir, project(join(other, "src")).dir);
    const { dir } = project(home);
    await mkdir(dir, { recursive: true });
    const query = (req) => request(home, req, { start: false });
    const list = { op: "list" };
    const submit = {
      op: "submit",
      check: true,
      id: randomUUID(),
      prompt: "Offline",
      delay: 5,
    };
    let processUnderTest;
    async function start() {
      processUnderTest = spawn(
        process.execPath,
        [join(import.meta.dirname, "../host.mjs"), dir],
        { stdio: "ignore" },
      );
      for (let i = 0; i < 100; i++) {
        if (processUnderTest.exitCode !== null)
          assert.fail("Host startup failed");
        try {
          const r = await query(list);
          if (r.pid) return r;
        } catch {}
        await wait(100);
      }
      assert.fail("Host did not answer");
    }
    async function kill() {
      if (
        processUnderTest?.exitCode === null &&
        processUnderTest.signalCode === null
      ) {
        const exited = once(processUnderTest, "exit");
        processUnderTest.kill("SIGKILL");
        await exited;
      }
    }
    try {
      const first = await start();
      assert.equal(first.items.length, 0);
      const rows = await Promise.all([query(submit), query(submit)]);
      assert.equal(rows[0].pid, rows[1].pid);
      assert.equal(rows[0].item.status, "scheduled");
      assert.equal((await query(list)).items.length, 1);
      assert.deepEqual((await request(other, list)).items, []);
      await assert.rejects(
        query({ ...submit, prompt: "different" }),
        /CONFLICT/,
      );
      await assert.rejects(query({ ...submit, delay: -1 }), /BAD_REQUEST/);
      await assert.rejects(
        query({ ...submit, id: randomUUID(), check: false }),
        /PI_LOGIN/,
      );
      await kill();
      const second = await start();
      assert.notEqual(first.pid, second.pid);
      assert.equal(second.items[0].id, submit.id);
      await wait(Math.max(0, rows[0].item.at - Date.now()) + 500);
      const report = { op: "report", id: submit.id.slice(0, 8) };
      const { item } = await query(report);
      assert.equal(item.status, "done");
      assert.ok(item.finished >= item.at);
      assert.match(item.result, new RegExp("Host " + second.pid + " "));
      await kill();
      await start();
      assert.deepEqual((await query(report)).item, item);
      await assert.rejects(query({ op: "report", id: "absent" }), /NO_MATCH/);
    } finally {
      await kill();
      await rm(home, { recursive: true, force: true });
    }
  },
);
