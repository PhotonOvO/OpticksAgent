import { fixture, Offline } from "./fixture.mjs";
import { run, verify } from "../dist/controller.js";
import { Journal } from "../dist/store.js";
import { ensure } from "../dist/domain.js";
const f = fixture();
console.log(
  "Offline model responses. Real Git, Node checks, Pi routing requests and SQLite journal.",
  f.root,
);
if (process.argv.includes("--prepare")) {
  console.log("Prepared only. Review plan.json before using it.");
  process.exit(0);
}
f.init();
const runtime = new Offline();
const s = await run(f.dir, runtime, "offline");
const j = new Journal(f.dir, true);
try {
  const result = verify(j);
  console.log(
    JSON.stringify(
      {
        result,
        decisions: s.decisions.map((d) => ({
          id: d.id,
          selected: d.advice?.choice,
          rejected: d.advice?.rejections,
        })),
        calls: runtime.calls.map((r) => r.role + " " + r.model),
        tasks: s.tasks,
      },
      null,
      2,
    ),
  );
  ensure(s.status === "COMPLETE" && s.phases.length === 2, "Demo incomplete");
} finally {
  j.close();
}
if (!process.argv.includes("--keep")) f.cleanup();
