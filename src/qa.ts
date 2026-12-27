import { readFileSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import {
  digest,
  ensure,
  hash,
  parsePlan,
  qaVectors,
  type Plan,
  type Runtime,
} from "./domain.js";
import { check, clean, separate } from "./workspace.js";

type QA = NonNullable<Plan["phases"][number]["qa"]>;
type Answer = { id: string; observed: string };
const answer = z.strictObject({
  id: z.string().max(64),
  observed: z.string().max(2048),
});

export function driverHash(file: string) {
  const info = lstatSync(file);
  ensure(
    isAbsolute(file) &&
      file.endsWith(".mjs") &&
      info.isFile() &&
      info.size > 0 &&
      info.size <= 2097152,
    "QA requires an external standalone .mjs driver",
  );
  return hash(readFileSync(file));
}
export function validateQA(q: QA, root: string) {
  separate(root, realpathSync(q.driver));
  ensure(driverHash(q.driver) === q.sha256, "QA driver changed");
}

export function qaRequest(plan: Plan, phaseId: string, brief: string) {
  const phase = plan.phases.find((p) => p.id === phaseId);
  ensure(
    phase && !phase.qa && brief.trim(),
    "Supply a contract and a phase without existing QA",
  );
  const request = {
    role: "qa" as const,
    model: "deepseek/deepseek-v4-flash",
    timeoutMs: plan.limits.callSeconds * 1000,
    input: {
      base: plan.base,
      phase: phase.id,
      goal: phase.goal,
      constraints: plan.constraints,
      brief,
    },
  };
  ensure(
    Buffer.byteLength(JSON.stringify(request)) <= plan.limits.maxContextBytes,
    "QA request too large",
  );
  return request;
}
export async function proposeQA(
  plan: Plan,
  phase: string,
  brief: string,
  runtime: Runtime,
  approve: string,
) {
  const request = qaRequest(plan, phase, brief);
  ensure(digest(request) === approve, "QA request approval mismatch");
  const reply = await runtime.ask(request);
  return {
    requestHash: approve,
    vectors: qaVectors.parse(reply.data),
    usage: reply.usage,
  };
}

export function attachQA(
  plan: Plan,
  phaseId: string,
  driver: string,
  vectors: unknown,
) {
  const draft = structuredClone(plan);
  const phase = draft.phases.find((p) => p.id === phaseId);
  ensure(phase && !phase.qa, "Missing phase or QA already attached");
  const file = resolve(driver);
  phase.qa = {
    driver: file,
    sha256: driverHash(file),
    vectors: qaVectors.parse(vectors),
  };
  for (const p of draft.phases) p.authorized = false;
  return parsePlan(draft);
}

function suites(plan: Plan, index: number) {
  return plan.phases
    .slice(0, index + 1)
    .flatMap((phase) => (phase.qa ? [{ phase: phase.id, q: phase.qa }] : []));
}

export type QAResult = {
  phase: string;
  head: string;
  driver: string;
  id: string;
  vector: string;
  actual: string;
  pass: boolean;
};
export async function evaluateQA(
  plan: Plan,
  index: number,
  head: string,
  root: string,
  env: Record<string, string>,
  remaining: () => number,
) {
  const results: QAResult[] = [];
  for (const { phase, q } of suites(plan, index)) {
    validateQA(q, root);
    for (const vector of q.vectors.cases) {
      ensure(driverHash(q.driver) === q.sha256, "QA driver changed");
      const payload = JSON.stringify({
        id: vector.id,
        input: vector.input,
        revision: head,
      });
      const run = await check(
        root,
        [process.execPath, q.driver, payload],
        remaining(),
        env,
      );
      clean(root, head);
      ensure(
        run.ok && run.output.length < 12000,
        "QA driver failed or exceeded output limit",
      );
      let reply: Answer;
      try {
        reply = answer.parse(JSON.parse(run.output));
      } catch {
        throw Error("Malformed QA reply");
      }
      ensure(reply.id === vector.id, "QA result ID mismatch");
      results.push({
        phase,
        head,
        driver: q.sha256,
        id: vector.id,
        vector: digest(vector),
        actual: hash(reply.observed),
        pass: reply.observed === vector.expected,
      });
    }
    ensure(driverHash(q.driver) === q.sha256, "QA driver changed");
  }
  return results;
}

export function verifyQA(
  plan: Plan,
  index: number,
  head: string,
  proof: QAResult[] = [],
) {
  const expected = suites(plan, index).flatMap(({ phase, q }) => {
    ensure(driverHash(q.driver) === q.sha256, "QA driver changed");
    return q.vectors.cases.map((v) => ({
      phase,
      head,
      driver: q.sha256,
      id: v.id,
      vector: digest(v),
      actual: hash(v.expected),
      pass: true,
    }));
  });
  ensure(digest(proof) === digest(expected), "Missing or invalid QA proof");
}
