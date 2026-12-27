#!/usr/bin/env node
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { ensure } from "../domain.js";
import { dispatch, pin, serve } from "./scheduler.js";

async function main() {
  const str = { type: "string" } as const;
  const { positionals, values: a } = parseArgs({
    allowPositionals: true,
    options: {
      config: str,
      approve: str,
      output: str,
      revision: str,
      "run-id": str,
      next: { type: "boolean" },
    },
  });
  const [cmd] = positionals;
  ensure(
    positionals.length === 1 && a.config,
    "Expected pin, dispatch or worker with --config",
  );
  const file = resolve(a.config);
  if (cmd === "pin") return pin(file);
  ensure(a.approve && a.revision, "Expected --approve and --revision");
  if (cmd === "worker") {
    ensure(
      Boolean(a.next) !== Boolean(a["run-id"]),
      "Choose --run-id or --next",
    );
    return { completed: await serve(file, a.approve, a.revision, a["run-id"]) };
  }
  ensure(
    cmd === "dispatch" && a.output && a["run-id"] && !a.next,
    "Expected dispatch --output .../measurement.json --run-id UUID",
  );
  return dispatch(file, a.approve, resolve(a.output), a.revision, a["run-id"]);
}

process.once("SIGTERM", () => process.exit(143));
process.once("SIGINT", () => process.exit(130));
main()
  .then((v) => console.log(JSON.stringify(v, null, 2)))
  .catch((e) => {
    console.error(
      e instanceof Error && e.name === "Error" && !("code" in e)
        ? e.message.slice(0, 120)
        : "Device job stopped. Inspect the approved config and local evidence.",
    );
    process.exitCode = 1;
  });
