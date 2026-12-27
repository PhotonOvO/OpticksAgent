#!/usr/bin/env node
import { parseArgs } from "node:util";
import { ensure, message } from "../domain.js";
import { analyzeSequences } from "./analysis.js";

try {
  const str = { type: "string" } as const;
  const { values: a } = parseArgs({
    options: {
      baseline: str,
      candidate: str,
      "expected-baseline": str,
      "expected-candidate": str,
      bridge: str,
      question: str,
      frame: str,
      approve: str,
      help: { type: "boolean" },
    },
  });
  if (a.help) {
    console.log(
      "node dist/vision/cli.js --baseline reference.json --candidate run.json [--expected-baseline SHA --expected-candidate SHA] [--bridge ABS.mjs --frame INDEX --question TEXT [--approve HASH]]",
    );
  } else {
    ensure(a.baseline && a.candidate, "Provide --baseline and --candidate");
    if (a.frame !== undefined)
      ensure(/^(0|[1-9]\d*)$/.test(a.frame), "Invalid frame index");
    const report = analyzeSequences(a.baseline, a.candidate, {
      expectedBaseline: a["expected-baseline"],
      expectedCandidate: a["expected-candidate"],
      bridge: a.bridge,
      question: a.question,
      frame: a.frame !== undefined ? Number(a.frame) : undefined,
      approve: a.approve,
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.invalidSamples) process.exitCode = 2;
  }
} catch (error) {
  console.error(message(error).slice(0, 1200));
  process.exitCode = 1;
}
