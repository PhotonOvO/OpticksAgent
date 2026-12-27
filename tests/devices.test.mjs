import test from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  mkdtempSync,
  realpathSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  rmSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { spawnSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { git } from "../dist/workspace.js";
import { hash } from "../dist/domain.js";
import { pin } from "../dist/devices/scheduler.js";

const cli = resolve("dist/devices/cli.js");
const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const save = (p, v) => writeFileSync(p, JSON.stringify(v));

function pixel() {
  const four = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const chunk = (tag, data) => {
    const content = Buffer.concat([Buffer.from(tag), data]);
    return Buffer.concat([four(data.length), content, four(crc32(content))]);
  };
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk(
      "IHDR",
      Buffer.concat([four(1), four(1), Buffer.from([8, 2, 0, 0, 0])]),
    ),
    chunk("IDAT", deflateSync(Buffer.from([0, 2, 3, 4]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// These processes only exercise the protocol. No device, network or model.
function fixture(
  t,
  { remote = false, mode = "benchmark", fault = "none" } = {},
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "opticks-device-")));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const sub = (name) => {
    const path = join(dir, name);
    mkdirSync(path);
    return path;
  };
  const repo = sub("candidate");
  git(repo, "init", "-q");
  writeFileSync(join(repo, "code"), "candidate");
  git(repo, "add", ".");
  git(
    repo,
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "init",
  );
  const revision = git(repo, "rev-parse", "HEAD");
  const workerRepo = join(dir, "preprovisioned");
  if (remote) git(dir, "clone", "-q", "--no-local", repo, workerRepo);
  const adapter = join(dir, "approved adapter.mjs");
  const stateDir = sub("state");
  const inbox = sub("queue");
  const out = sub("result");
  const output = join(out, "measurement.json");
  const runId = randomUUID();
  const target = {
    platform: process.platform,
    backend: "Vulkan",
    device: "fake-01",
    mode,
  };
  writeFileSync(
    adapter,
    `
    import {dirname, join} from "node:path";
    import {mkdirSync,writeFileSync,readFileSync} from "node:fs";
    const [stage,input]=process.argv.slice(2);
    const root=dirname(input);
    const {target,revision,runId}=JSON.parse(readFileSync(input));
    const fail=${JSON.stringify(fault)};
    if(process.env.DEVICE_UNDECLARED_TOKEN || readFileSync("code","utf8")!=="candidate")process.exit(10);
    if(stage==="probe"){
      if(fail==="wrong-device")target.device="another";
      if(fail==="premature") for(const step of ["build","deploy"]){
        mkdirSync(join(root,step));
        writeFileSync(join(root,step,process.platform==="win32"?"viewer.exe":"viewer"),revision);
      }
      writeFileSync(join(root,"probe.json"),JSON.stringify({target,revision,runId}));
    }else if(stage==="build"||stage==="deploy"){
      if(fail==="premature")process.exit(0);
      if(stage==="build"&&fail==="timeout") await new Promise(r=>setTimeout(r,30000));
      mkdirSync(join(root,stage));
      const bytes=fail==="checksum"&&stage==="deploy"?"changed":revision;
      writeFileSync(join(root,stage,process.platform==="win32"?"viewer.exe":"viewer"),bytes);
    }else{
      writeFileSync(join(root,"frame.png"),Buffer.from("${pixel().toString("base64")}","base64"));
      if(stage==="benchmark"&&fail!=="missing"){
        writeFileSync(join(root,"measurement.json"),JSON.stringify({
          mode:"benchmark",revision,runId:fail==="stale"?"old":runId,image:"frame.png",
          environment:{backend:target.backend,device:target.device,width:1,height:1,quality:"high",scene:"cube",camera:"front",firstFrame:3,warmupFrames:3,driver:"v"},
          gpuMs:[10,10,10,10,10]
        }));
      }
    }`,
  );
  const profile = join(dir, "worker.json");
  const worker = {
    kind: "worker",
    version: 1,
    target,
    stateDir,
    adapter,
    sha256: hash(readFileSync(adapter)),
    timeoutMs: fault === "timeout" ? 2500 : 20000,
    ...(remote ? { inbox } : {}),
  };
  save(profile, worker);
  const approval = pin(profile).approval;
  const route = {
    target,
    approval,
    ...(remote ? { via: "queue", inbox } : { via: "local", config: profile }),
  };
  const file = join(dir, "fleet.json");
  const other = {
    ...route,
    target: {
      ...target,
      platform: "darwin",
      device: "another",
      backend: "Metal",
    },
  };
  const fleet = {
    kind: "fleet",
    version: 1,
    target,
    routes: [other, route],
    timeoutMs: 20000,
  };
  save(file, fleet);
  const fleetApproval = pin(file).approval;
  const invoke = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd: repo,
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, DEVICE_UNDECLARED_TOKEN: "private" },
    });
  const dispatch = (a = fleetApproval, rev = revision) =>
    invoke(
      "dispatch",
      "--config",
      file,
      "--approve",
      a,
      "--output",
      output,
      "--run-id",
      runId,
      "--revision",
      rev,
    );
  const workerArgs = [
    "worker",
    "--config",
    profile,
    "--approve",
    approval,
    "--revision",
    revision,
  ];
  return {
    invoke,
    dispatch,
    file,
    fleet,
    runId,
    revision,
    inbox,
    adapter,
    workerArgs,
    workerRepo,
    output,
    out,
    lease: join(stateDir, "device-" + hash(target.device) + ".lock"),
    stateDir,
  };
}

test("dispatch filters the fleet, validates each stage and seals benchmark results", (t) => {
  const f = fixture(t);
  const r = f.dispatch();
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.result.buildHash, hash(f.revision));
  assert.equal(report.result.imageHash, hash(pixel()));
  assert.equal(read(f.output).runId, f.runId);
  assert.equal(existsSync(f.lease), false);
  assert.deepEqual(
    readFileSync(join(f.stateDir, f.runId, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse)
      .filter((e) => e.event === "started")
      .map((e) => e.stage),
    ["probe", "build", "deploy", "benchmark"],
  );
  assert.equal(f.dispatch().status, 1);
});

test("a separate worker consumes one queue ticket on the exact pre-staged Git revision", async (t) => {
  const f = fixture(t, { remote: true, mode: "capture" });
  const child = spawn(process.execPath, [cli, ...f.workerArgs, "--next"], {
    cwd: f.workerRepo,
    stdio: "pipe",
    timeout: 30000,
  });
  let errors = "";
  child.stderr.on("data", (b) => (errors += b));
  const done = new Promise((res, rej) => {
    child.once("close", res);
    child.once("error", rej);
  });
  const dispatch = f.dispatch();
  assert.equal(await done, 0, errors);
  assert.equal(dispatch.status, 0, dispatch.stderr);
  assert.equal(existsSync(f.output), false);
  assert.deepEqual(readFileSync(join(f.out, "frame.png")), pixel());
  const published = read(join(f.inbox, f.runId, "request.json"));
  assert.equal(published.revision, f.revision);
  assert.doesNotMatch(JSON.stringify(published), /adapter|[\\/]/);
  assert.equal(f.invoke(...f.workerArgs, "--run-id", f.runId).status, 1);
});

test("no launch with wrong approval, modified adapter, dirty selection or stale version", (t) => {
  const f = fixture(t);
  assert.equal(f.dispatch("0".repeat(64)).status, 1);
  assert.equal(f.dispatch(undefined, "0".repeat(40)).status, 1);
  const incompatible = { ...f.fleet, routes: f.fleet.routes.slice(0, 1) };
  save(f.file, incompatible);
  assert.equal(f.dispatch(pin(f.file).approval).status, 1);
  save(f.file, { ...f.fleet, routes: [...f.fleet.routes, f.fleet.routes[1]] });
  assert.equal(f.dispatch(pin(f.file).approval).status, 1);
  save(f.file, f.fleet);
  writeFileSync(f.adapter, "throw Error('never launched')");
  assert.equal(f.dispatch().status, 1);
  assert.deepEqual(readdirSync(f.stateDir), []);
});

test("a stale or live lease is never stolen", (t) => {
  const f = fixture(t);
  writeFileSync(f.lease, "prior");
  assert.equal(f.dispatch().status, 1);
  assert.equal(readFileSync(f.lease, "utf8"), "prior");
  assert.equal(existsSync(join(f.stateDir, f.runId, "events.jsonl")), false);
});

for (const fault of [
  "premature",
  "wrong-device",
  "checksum",
  "stale",
  "missing",
  "timeout",
]) {
  test(
    "invalid or interrupted work leaves the lease and publishes no result: " +
      fault,
    (t) => {
      const f = fixture(t, { fault });
      const r = f.dispatch();
      assert.equal(r.status, 1, r.stderr);
      assert.equal(readFileSync(f.lease, "utf8"), f.runId);
      assert.equal(existsSync(f.output), false);
      assert.equal(existsSync(join(f.out, "result.json")), false);
      const log = readFileSync(
        join(f.stateDir, f.runId, "events.jsonl"),
        "utf8",
      );
      if (fault === "wrong-device") assert.doesNotMatch(log, /build/);
      if (fault === "checksum" || fault === "timeout")
        assert.doesNotMatch(log, /benchmark/);
      if (fault === "timeout") assert.match(log, /"timedOut":true/);
      assert.equal(f.dispatch().status, 1);
      assert.equal(
        readFileSync(join(f.stateDir, f.runId, "events.jsonl"), "utf8"),
        log,
      );
    },
  );
}

test("the V3 runner wrapper uses its pinned fleet and writes consumable benchmark evidence", (t) => {
  const f = fixture(t);
  const script = join(f.stateDir, "runner.mjs");
  const runner = readFileSync("examples/devices/benchmark-runner.mjs", "utf8")
    .replace(
      'const scheduler = "";',
      "const scheduler = " +
        JSON.stringify(resolve("dist/devices/scheduler.js")) +
        ";",
    )
    .replace(
      'const fleet = "";',
      "const fleet = " + JSON.stringify(f.file) + ";",
    )
    .replace(
      'const approval = "";',
      "const approval = " + JSON.stringify(pin(f.file).approval) + ";",
    );
  writeFileSync(script, runner);
  const r = spawnSync(
    process.execPath,
    [script, f.output, f.revision, f.runId],
    {
      cwd: join(f.stateDir, "..", "candidate"),
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read(f.output).revision, f.revision);
  assert.deepEqual(readFileSync(join(f.out, "frame.png")), pixel());
});

test("the Opticks Viewer adapter refuses formal GPU timing before launching any engine", (t) => {
  const f = fixture(t);
  const req = join(f.stateDir, "request.json");
  save(req, { revision: f.revision, runId: f.runId, target: f.fleet.target });
  const r = spawnSync(
    process.execPath,
    ["examples/devices/opticks-viewer.mjs", "probe", req],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 1);
  if (process.platform === "win32" || process.platform === "darwin")
    assert.match(r.stderr, /no independent GPU frame sampler/);
  assert.deepEqual(readdirSync(f.stateDir), ["request.json"]);
});

test("queue expiry does not trigger failover, a late worker cannot claim it", (t) => {
  const f = fixture(t, { remote: true });
  save(f.file, { ...f.fleet, timeoutMs: 1500 });
  const r = f.dispatch(pin(f.file).approval);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /timed out/);
  assert.deepEqual(readdirSync(join(f.inbox, f.runId)), ["request.json"]);
  const late = f.invoke(...f.workerArgs, "--run-id", f.runId);
  assert.equal(late.status, 1);
  assert.match(late.stderr, /timed out/);
  assert.deepEqual(readdirSync(f.stateDir), []);
});
