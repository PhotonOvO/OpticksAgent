import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";

test("soak harness needs a new directory and verifies an actual child death, wait and recovery", (t) => {
  const root = mkdtempSync(join(tmpdir(), "opticks-soak-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "run");
  const invoke = (seconds) =>
    spawnSync(
      process.execPath,
      [
        "examples/soak.mjs",
        "--out",
        dir,
        "--seconds",
        seconds,
        "--poll-ms",
        "1000",
      ],
      { encoding: "utf8", timeout: 60000, windowsHide: true },
    );
  assert.equal(invoke("0").status, 1);
  const first = invoke("1");
  assert.equal(first.status, 0, first.stderr);
  const events = readFileSync(join(dir, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  assert.ok(events[0].offline);
  assert.equal(events.at(-1).kind, "complete");
  assert.equal(events.at(-1).cycles, 1);
  assert.ok(events.at(-1).elapsedMs >= 1000);
  assert.ok(events.some((e) => e.kind === "worker" && e.fault === "after"));
  assert.equal(invoke("1").status, 1);
});
