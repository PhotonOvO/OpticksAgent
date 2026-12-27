#!/usr/bin/env node
import { parseArgs } from "node:util";
import { ensure, message } from "../domain.js";
import { filterSchema, indexRun, recall, withdraw } from "./library.js";
import {
  advance,
  draft,
  draftBatch,
  prepare,
  readJson,
  status,
} from "./study.js";

async function main() {
  const str = { type: "string" } as const;
  const {
    positionals: [cmd],
    values: a,
  } = parseArgs({
    allowPositionals: true,
    options: {
      dir: str,
      spec: str,
      approve: str,
      output: str,
      id: str,
      steps: str,
      live: { type: "boolean" },
      state: str,
      library: str,
      filter: str,
      reason: str,
    },
  });
  const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));
  switch (cmd) {
    case undefined:
    case "help":
      return console.log(
        [
          "memory-import --library FILE --state V3_RUN",
          "recall --library FILE --filter QUERY.json",
          "revoke --library FILE --id FACT_ID --reason TEXT",
          "prepare --dir NEW --spec FILE",
          "status --dir DIR",
          "advance --dir DIR --approve HASH --live [--steps 1|2|3]",
          "draft --dir DIR --approve HASH --id PROTOTYPE --output NEW.json",
          "batch --dir DIR --approve HASH --output NEW_DIR",
        ].join("\n"),
      );
    case "memory-import":
      ensure(a.library && a.state, "Missing --library or --state");
      return print(indexRun(a.library, a.state));
    case "recall":
      ensure(a.library && a.filter, "Missing --library or --filter");
      return print(recall(a.library, filterSchema.parse(readJson(a.filter))));
    case "revoke":
      ensure(
        a.library && a.id && a.reason,
        "Missing --library, --id or --reason",
      );
      return print(withdraw(a.library, a.id, a.reason));
    case "prepare":
      ensure(a.dir && a.spec, "Missing --dir or --spec");
      return print(prepare(a.dir, a.spec));
    case "status":
      ensure(a.dir, "Missing --dir");
      return print(status(a.dir));
    case "advance": {
      ensure(
        a.dir && a.approve && a.live,
        "Require --dir, --approve and --live",
      );
      return print(
        await advance(
          a.dir,
          a.approve,
          {
            async ask(request) {
              const { LiveRuntime } = await import("../runtime/live.js");
              return new LiveRuntime().ask(request);
            },
          },
          Number(a.steps ?? 1),
        ),
      );
    }
    case "batch":
      ensure(
        a.dir && a.approve && a.output,
        "Missing --dir, --approve or --output",
      );
      return print(draftBatch(a.dir, a.approve, a.output));
    case "draft":
      ensure(
        a.dir && a.approve && a.id && a.output,
        "Missing --dir, --approve, --id or --output",
      );
      return print(draft(a.dir, a.approve, a.id, a.output));
    default:
      throw Error("Unknown command. Use help.");
  }
}

main().catch((e) => {
  console.error(
    e instanceof Error && e.name === "ZodError"
      ? "Invalid research input or output"
      : message(e).slice(0, 240),
  );
  process.exitCode = 1;
});
