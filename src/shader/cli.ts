#!/usr/bin/env node
import { parseArgs } from "node:util";
import { ensure, message } from "../domain.js";
import { fileBytes, inspectModule } from "./inspect.js";

try {
  const str = { type: "string" } as const;
  const { values: o } = parseArgs({
    options: {
      module: str,
      entry: str,
      stage: str,
      line: str,
      file: str,
      result: str,
      offset: str,
      trace: str,
      layout: str,
      help: { type: "boolean" },
    },
  });
  if (o.help)
    console.log(
      "node dist/shader/cli.js --module FILE.spv [--entry main --stage GLCompute] [--line N [--file NAME] | --result %ID | --offset BYTE] [--trace FILE.json] [--layout CPU.json]",
    );
  else {
    ensure(o.module, "Missing --module. Try --help");
    const info = inspectModule(o.module, {
      entry: o.entry,
      stage: o.stage,
      file: o.file,
      line: o.line !== undefined ? Number(o.line) : undefined,
      result: o.result,
      offset: o.offset !== undefined ? Number(o.offset) : undefined,
      layout:
        o.layout !== undefined
          ? JSON.parse(fileBytes(o.layout, 2 * 1024 * 1024).toString("utf8"))
          : undefined,
      trace:
        o.trace !== undefined
          ? JSON.parse(fileBytes(o.trace, 2 * 1024 * 1024).toString("utf8"))
          : undefined,
    });
    console.log(JSON.stringify(info, null, 2));
    if (info.layout?.issues.length) process.exitCode = 2;
  }
} catch (e) {
  console.error(
    e instanceof Error && e.name === "ZodError"
      ? "Bad trace or layout"
      : message(e).slice(0, 512),
  );
  process.exitCode = 1;
}
