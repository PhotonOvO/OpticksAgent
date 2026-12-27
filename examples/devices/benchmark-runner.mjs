// Copy outside the repository and fill these constants before benchmark-lock.
// The worker must implement the benchmark protocol with real GPU samples.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { isAbsolute } from "node:path";
const scheduler = ""; // absolute path to trusted dist/devices/scheduler.js
const fleet = ""; // absolute path to approved fleet.json
const approval = ""; // hash printed by node dist/devices/cli.js pin --config ...
assert(
  isAbsolute(scheduler) && isAbsolute(fleet) && /^[a-f0-9]{64}$/.test(approval),
);
const { dispatch, pin } = await import(pathToFileURL(scheduler).href);
assert.equal(pin(fleet).config.target.mode, "benchmark");
await dispatch(fleet, approval, ...process.argv.slice(2));
